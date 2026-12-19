/**
 * A file that changes between `grep`'s search and the read that tags it: rows are recorded as seen
 * on the file's version alone only when both reads saw one version; renames, retargeted symlinks,
 * swapped directories, writes in place and the racy window are compared row by row.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import { renameSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { getEditStore } from "@oh-my-pi/pi-coding-agent/edit/store";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import { RACY_STAMP_WINDOW_MS } from "@oh-my-pi/pi-coding-agent/tools/racy-stamp";
import * as piNatives from "@oh-my-pi/pi-natives";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { createSession, textOutput } from "./helpers/hashline-snapshot";

describe("read tool column truncation vs hashline snapshot", () => {
	let tmpDir: string;

	beforeAll(async () => {
		await Settings.init({ inMemory: true });
	});

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "read-column-trunc-test-"));
	});

	afterEach(async () => {
		await removeWithRetries(tmpDir);
	});

	// grep's rows come from its search, its tag from a later read of the file. A file that changes in
	// between must not have the earlier rows recorded as seen against the newer snapshot.
	describe("a file that changes between the search and the tag", () => {
		afterEach(() => {
			vi.restoreAllMocks();
			setSystemTime();
		});

		/** Greps `^needle`, running `change` after each native search returns. */
		async function grepWhileChanging(
			filePath: string,
			change?: () => Promise<void>,
		): Promise<{ session: ToolSession; grepText: string }> {
			const session = createSession(tmpDir, { "grep.contextBefore": 0, "grep.contextAfter": 0 });
			if (change) {
				const realGrep = piNatives.grep;
				vi.spyOn(piNatives, "grep").mockImplementation(async (options, ...rest) => {
					const result = await realGrep(options, ...rest);
					await change();
					return result;
				});
			}
			const grepText = textOutput(
				await new GrepTool(session).execute("grep-race", { pattern: "^needle", path: filePath }),
			);
			return { session, grepText };
		}

		async function editLine2(session: ToolSession, filePath: string): Promise<void> {
			const tag = getEditStore(session).headHash(filePath);
			expect(tag).not.toBeNull();
			await new EditTool(session, "hashline").execute("edit-race", {
				input: `[${filePath}#${tag}]\nPUT 2.=2:\n+EDITED\n`,
			});
		}

		it("does not treat a row as seen when its line changed after the search", async () => {
			const filePath = path.join(tmpDir, "race-changed.txt");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			const { session, grepText } = await grepWhileChanging(filePath, () =>
				fs.writeFile(filePath, "keep\nneedle new\nkeep\n"),
			);
			expect(grepText).toContain("needle old");
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nneedle new\nkeep\n");
		});

		it("treats the row as seen when the file did not change (control)", async () => {
			const filePath = path.join(tmpDir, "race-unchanged.txt");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			const { session } = await grepWhileChanging(filePath);
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nEDITED\nkeep\n");
		});

		// A file last written before the search start minus the racy window is trusted on its change
		// time alone; one written during the search is checked against its snapshot. The clock is set
		// `byMs` past that window from the latest change time among `paths` instead of waiting it out.
		async function ageAll(paths: readonly string[], byMs: number): Promise<void> {
			const ctimes = await Promise.all(paths.map(async target => (await fs.lstat(target)).ctimeMs));
			setSystemTime(new Date(Math.ceil(Math.max(...ctimes)) + RACY_STAMP_WINDOW_MS + byMs));
		}

		it("checks a file written before the search that changes during it", async () => {
			const filePath = path.join(tmpDir, "race-old-changed.txt");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			await ageAll([filePath, tmpDir], 200);
			// The write during the search is stamped with the moved clock's "now", after the search start.
			const { session } = await grepWhileChanging(filePath, async () => {
				await fs.writeFile(filePath, "keep\nneedle new\nkeep\n");
				await fs.utimes(filePath, new Date(), new Date());
			});
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nneedle new\nkeep\n");
		});

		it("trusts a file written before the search without copying its snapshot", async () => {
			const filePath = path.join(tmpDir, "race-old-unchanged.txt");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			await ageAll([filePath, tmpDir], 200);
			const session = createSession(tmpDir, { "grep.contextBefore": 0, "grep.contextAfter": 0 });
			const byHashText = vi.spyOn(getEditStore(session), "byHashText");
			await new GrepTool(session).execute("grep-race-old", { pattern: "^needle", path: filePath });
			expect(byHashText).not.toHaveBeenCalled();
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nEDITED\nkeep\n");
		});

		// A second grep of the unchanged file reuses the first tag without reading the file again (the
		// stamp cache); the version that tag's read left still matches the new search's read.
		it("trusts an unchanged file on a repeated grep without copying its snapshot", async () => {
			const filePath = path.join(tmpDir, "race-old-repeated.txt");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			await ageAll([filePath, tmpDir], 200);
			const session = createSession(tmpDir, { "grep.contextBefore": 0, "grep.contextAfter": 0 });
			const store = getEditStore(session);
			await new GrepTool(session).execute("grep-race-first", { pattern: "^needle", path: filePath });
			const record = vi.spyOn(store, "recordSnapshotFileWithStamp");
			const byHashText = vi.spyOn(store, "byHashText");
			await new GrepTool(session).execute("grep-race-again", { pattern: "^needle", path: filePath });
			expect(record).not.toHaveBeenCalled();
			expect(byHashText).not.toHaveBeenCalled();
		});

		// The tag cache's key holds the device: a file with the same inode, size, mtime and ctime on
		// another device is another file, so the next grep reads it again rather than reuse the tag.
		// The stat before the tag's read is stubbed to report another device.
		it("does not reuse a cached tag for the same stamps on another device", async () => {
			const filePath = path.join(tmpDir, "race-other-device.txt");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			await ageAll([filePath, tmpDir], 200);
			const session = createSession(tmpDir, { "grep.contextBefore": 0, "grep.contextAfter": 0 });
			const store = getEditStore(session);
			await new GrepTool(session).execute("grep-device-first", { pattern: "^needle", path: filePath });
			const realStat = fs.stat;
			vi.spyOn(fs, "stat").mockImplementation((async (target: string, options?: { bigint?: boolean }) => {
				const st = await realStat(target, { bigint: true });
				if (target !== filePath || !options?.bigint) return realStat(target, options as never);
				return { dev: st.dev + 1n, ino: st.ino, size: st.size, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs };
			}) as never);
			const record = vi.spyOn(store, "recordSnapshotFileWithStamp");
			await new GrepTool(session).execute("grep-device-again", { pattern: "^needle", path: filePath });
			expect(record).toHaveBeenCalled();
		});

		// The same holds for a file found by a directory search, which opens it relative to the
		// listed directory rather than by path.
		it("trusts an unchanged file found by a directory search without copying its snapshot", async () => {
			const dir = path.join(tmpDir, "race-dir-trusted");
			await fs.mkdir(dir);
			const filePath = path.join(dir, "f.txt");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			await ageAll([filePath, dir, tmpDir], 200);
			const session = createSession(tmpDir, { "grep.contextBefore": 0, "grep.contextAfter": 0 });
			const byHashText = vi.spyOn(getEditStore(session), "byHashText");
			await new GrepTool(session).execute("grep-race-dir-trusted", { pattern: "^needle", path: dir });
			expect(byHashText).not.toHaveBeenCalled();
		});

		// The changes below happen in real time, after a clock set 1 ms past the window: each one's
		// change time is real "now", after the search start, while every file's mtime is old. The
		// pause lets the real clock pass the search start even on a file system with coarse stamps.
		const settle = () => Bun.sleep(50);

		it("checks a file rewritten during the search with its mtime set back", async () => {
			const filePath = path.join(tmpDir, "race-mtime-back.txt");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			await ageAll([filePath, tmpDir], 1);
			const { session, grepText } = await grepWhileChanging(filePath, async () => {
				await settle();
				await fs.writeFile(filePath, "keep\nneedle new\nkeep\n");
				// `touch -d`: the mtime goes back, the ctime cannot.
				await fs.utimes(filePath, new Date("2000-01-01T00:00:00Z"), new Date("2000-01-01T00:00:00Z"));
			});
			expect(grepText).toContain("needle old");
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nneedle new\nkeep\n");
		});

		it("checks a file whose symlink is retargeted during the search", async () => {
			const oldPath = path.join(tmpDir, "race-link-old.txt");
			const newPath = path.join(tmpDir, "race-link-new.txt");
			const linkPath = path.join(tmpDir, "race-link.txt");
			await fs.writeFile(oldPath, "keep\nneedle old\nkeep\n");
			await fs.writeFile(newPath, "keep\nneedle new\nkeep\n");
			await fs.symlink(oldPath, linkPath);
			await ageAll([oldPath, newPath, linkPath, tmpDir], 1);
			const { session, grepText } = await grepWhileChanging(linkPath, async () => {
				await settle();
				await fs.symlink(newPath, `${linkPath}.next`);
				await fs.rename(`${linkPath}.next`, linkPath);
			});
			expect(grepText).toContain("needle old");
			await editLine2(session, linkPath);
			expect(await fs.readFile(newPath, "utf8")).toBe("keep\nneedle new\nkeep\n");
		});

		it("checks a file whose directory is swapped during the search", async () => {
			const dir = path.join(tmpDir, "race-dir");
			const next = path.join(tmpDir, "race-dir-next");
			await fs.mkdir(dir);
			await fs.mkdir(next);
			await fs.writeFile(path.join(dir, "f.txt"), "keep\nneedle old\nkeep\n");
			await fs.writeFile(path.join(next, "f.txt"), "keep\nneedle new\nkeep\n");
			await ageAll([dir, next, path.join(dir, "f.txt"), path.join(next, "f.txt"), tmpDir], 1);
			const filePath = path.join(dir, "f.txt");
			const { session, grepText } = await grepWhileChanging(dir, async () => {
				await settle();
				await fs.rename(dir, `${dir}-old`);
				await fs.rename(next, dir);
			});
			expect(grepText).toContain("needle old");
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nneedle new\nkeep\n");
		});

		it("checks a file under a directory symlink whose target is swapped during the search", async () => {
			const real = path.join(tmpDir, "race-real");
			const next = path.join(tmpDir, "race-real-next");
			const link = path.join(tmpDir, "race-real-link");
			await fs.mkdir(real);
			await fs.mkdir(next);
			await fs.writeFile(path.join(real, "f.txt"), "keep\nneedle old\nkeep\n");
			await fs.writeFile(path.join(next, "f.txt"), "keep\nneedle new\nkeep\n");
			await fs.symlink(real, link);
			await ageAll([real, next, link, path.join(real, "f.txt"), path.join(next, "f.txt"), tmpDir], 1);
			const filePath = path.join(link, "f.txt");
			const { session, grepText } = await grepWhileChanging(link, async () => {
				await settle();
				await fs.rename(real, `${real}-old`);
				await fs.rename(next, real);
			});
			expect(grepText).toContain("needle old");
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nneedle new\nkeep\n");
		});

		// The searched directory is itself a symlink, retargeted: only the link's own ctime moves, since
		// its parent is above the search root and both targets are old.
		it("checks a file under a searched directory symlink retargeted during the search", async () => {
			const real = path.join(tmpDir, "race-root-a");
			const next = path.join(tmpDir, "race-root-b");
			const link = path.join(tmpDir, "race-root-link");
			await fs.mkdir(real);
			await fs.mkdir(next);
			await fs.writeFile(path.join(real, "f.txt"), "keep\nneedle old\nkeep\n");
			await fs.writeFile(path.join(next, "f.txt"), "keep\nneedle new\nkeep\n");
			await fs.symlink(real, link);
			await ageAll([real, next, link, path.join(real, "f.txt"), path.join(next, "f.txt"), tmpDir], 1);
			const filePath = path.join(link, "f.txt");
			const { session, grepText } = await grepWhileChanging(link, async () => {
				await settle();
				await fs.symlink(next, `${link}.next`);
				await fs.rename(`${link}.next`, link);
			});
			expect(grepText).toContain("needle old");
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nneedle new\nkeep\n");
		});

		// An explicit file path whose higher ancestor is renamed aside and a replacement put in its
		// place: every directory next to the file is old, only the file it names is another.
		it("checks a file named by an explicit path whose higher ancestor is replaced during the search", async () => {
			const current = path.join(tmpDir, "race-current");
			const next = path.join(tmpDir, "race-current-next");
			await fs.mkdir(path.join(current, "middle"), { recursive: true });
			await fs.mkdir(path.join(next, "middle"), { recursive: true });
			const filePath = path.join(current, "middle", "file.txt");
			const nextFile = path.join(next, "middle", "file.txt");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			await fs.writeFile(nextFile, "keep\nneedle new\nkeep\n");
			await ageAll([current, next, path.dirname(filePath), path.dirname(nextFile), filePath, nextFile, tmpDir], 1);
			const { session, grepText } = await grepWhileChanging(filePath, async () => {
				await settle();
				await fs.rename(current, `${current}-old`);
				await fs.rename(next, current);
			});
			expect(grepText).toContain("needle old");
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nneedle new\nkeep\n");
		});

		// The same inode rewritten in place during the search, with the session's clock ahead of the
		// file system's (one whose clock lags): the write's ctime reads older than the search start,
		// so only the file's own version, taken by the search and by the tag, can tell.
		it("checks a file rewritten in place during the search when its stamps read older than the search", async () => {
			const filePath = path.join(tmpDir, "race-in-place.txt");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			const { ino } = await fs.stat(filePath);
			await ageAll([filePath, tmpDir], 200);
			const { session, grepText } = await grepWhileChanging(filePath, () =>
				fs.writeFile(filePath, "keep\nneedle new\nkeep\n"),
			);
			expect((await fs.stat(filePath)).ino).toBe(ino);
			expect(grepText).toContain("needle old");
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nneedle new\nkeep\n");
		});

		// A tag whose read reports no file version (a platform without file identity) is compared,
		// never trusted, even for a file older than the window.
		it("compares a file whose tag's read reports no version", async () => {
			const filePath = path.join(tmpDir, "race-no-version.txt");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			await ageAll([filePath, tmpDir], 200);
			const session = createSession(tmpDir, { "grep.contextBefore": 0, "grep.contextAfter": 0 });
			const store = getEditStore(session);
			const record = store.recordSnapshotFileWithStamp.bind(store);
			vi.spyOn(store, "recordSnapshotFileWithStamp").mockImplementation(absolutePath => {
				const recorded = record(absolutePath);
				return recorded && { tag: recorded.tag, stamp: undefined };
			});
			const byHashText = vi.spyOn(store, "byHashText");
			await new GrepTool(session).execute("grep-race-no-version", { pattern: "^needle", path: filePath });
			expect(byHashText).toHaveBeenCalled();
		});

		// No false refusal: a file left unchanged after a write 1 s before the search is inside the
		// window, so its rows are compared, match, and stay editable.
		it("keeps editable a file written 1 s before the search and left unchanged", async () => {
			const filePath = path.join(tmpDir, "race-recent-unchanged.txt");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			const { ctimeMs } = await fs.stat(filePath);
			setSystemTime(new Date(Math.ceil(ctimeMs) + 1_000));
			const { session } = await grepWhileChanging(filePath);
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nEDITED\nkeep\n");
		});

		it("checks a file an old file is renamed over during the search", async () => {
			const filePath = path.join(tmpDir, "race-renamed-over.txt");
			const oldFile = path.join(tmpDir, "race-renamed-over.next");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			await fs.writeFile(oldFile, "keep\nneedle new\nkeep\n");
			await ageAll([filePath, oldFile, tmpDir], 1);
			const { session, grepText } = await grepWhileChanging(filePath, async () => {
				await settle();
				await fs.rename(oldFile, filePath);
			});
			expect(grepText).toContain("needle old");
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nneedle new\nkeep\n");
		});

		it("checks a file named by an explicit path whose own directory is swapped during the search", async () => {
			const dir = path.join(tmpDir, "race-own-dir");
			const next = path.join(tmpDir, "race-own-dir-next");
			await fs.mkdir(dir);
			await fs.mkdir(next);
			const filePath = path.join(dir, "f.txt");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			await fs.writeFile(path.join(next, "f.txt"), "keep\nneedle new\nkeep\n");
			await ageAll([dir, next, filePath, path.join(next, "f.txt"), tmpDir], 1);
			const { session, grepText } = await grepWhileChanging(filePath, async () => {
				await settle();
				await fs.rename(dir, `${dir}-old`);
				await fs.rename(next, dir);
			});
			expect(grepText).toContain("needle old");
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nneedle new\nkeep\n");
		});

		it("checks a file whose grandparent is swapped during a directory search above it", async () => {
			const top = path.join(tmpDir, "race-top");
			const grandparent = path.join(top, "gp");
			const next = path.join(top, "gp-next");
			await fs.mkdir(path.join(grandparent, "parent"), { recursive: true });
			await fs.mkdir(path.join(next, "parent"), { recursive: true });
			const filePath = path.join(grandparent, "parent", "f.txt");
			const nextFile = path.join(next, "parent", "f.txt");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			await fs.writeFile(nextFile, "keep\nneedle new\nkeep\n");
			await ageAll(
				[top, grandparent, next, path.dirname(filePath), path.dirname(nextFile), filePath, nextFile, tmpDir],
				1,
			);
			const { session, grepText } = await grepWhileChanging(top, async () => {
				await settle();
				await fs.rename(grandparent, `${grandparent}-old`);
				await fs.rename(next, grandparent);
			});
			expect(grepText).toContain("needle old");
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nneedle new\nkeep\n");
		});

		it("checks a file under a directory symlink when a directory above its target is swapped", async () => {
			const up = path.join(tmpDir, "race-up");
			const next = path.join(tmpDir, "race-up-next");
			const link = path.join(tmpDir, "race-up-link");
			await fs.mkdir(path.join(up, "real"), { recursive: true });
			await fs.mkdir(path.join(next, "real"), { recursive: true });
			const realFile = path.join(up, "real", "f.txt");
			const nextFile = path.join(next, "real", "f.txt");
			await fs.writeFile(realFile, "keep\nneedle old\nkeep\n");
			await fs.writeFile(nextFile, "keep\nneedle new\nkeep\n");
			await fs.symlink(path.join(up, "real"), link);
			await ageAll([up, next, link, path.dirname(realFile), path.dirname(nextFile), realFile, nextFile, tmpDir], 1);
			const filePath = path.join(link, "f.txt");
			const { session, grepText } = await grepWhileChanging(link, async () => {
				await settle();
				await fs.rename(up, `${up}-old`);
				await fs.rename(next, up);
			});
			expect(grepText).toContain("needle old");
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nneedle new\nkeep\n");
		});

		// A long match row is fetched again at full width by a second native read. Whatever names
		// another file for that read alone, and the first file again for the tag, leaves the search's
		// version and the tag's equal while the row shown came from the other file: the widened row's
		// own read must count. `around` changes the path before the second read and, with `after`,
		// restores it after.
		const WIDE_A = `keep\nneedle ${"a".repeat(1_000)}\nkeep\n`;
		const WIDE_B = `keep\nneedle ${"b".repeat(1_000)}\nkeep\n`;
		async function grepAroundWidening(
			searchPath: string,
			around?: { before(): Promise<void>; after?(): Promise<void> },
			contextBefore = 0,
		) {
			const session = createSession(tmpDir, {
				"grep.contextBefore": contextBefore,
				"grep.contextAfter": 0,
				"grep.maxColumns": 4_096,
			});
			const realGrep = piNatives.grep;
			let calls = 0;
			vi.spyOn(piNatives, "grep").mockImplementation(async (options, ...rest) => {
				if (++calls !== 2 || !around) return realGrep(options, ...rest);
				await around.before();
				try {
					return await realGrep(options, ...rest);
				} finally {
					await around.after?.();
				}
			});
			const byHashText = vi.spyOn(getEditStore(session), "byHashText");
			const grepText = textOutput(
				await new GrepTool(session).execute("grep-widen", { pattern: "^needle", path: searchPath }),
			);
			expect(calls).toBe(2);
			return { session, grepText, byHashText };
		}

		/** A symlink to A, with B beside it, all older than the window. */
		async function linkedPair() {
			const fileA = path.join(tmpDir, "widen-a.txt");
			const fileB = path.join(tmpDir, "widen-b.txt");
			const link = path.join(tmpDir, "widen-link.txt");
			await fs.writeFile(fileA, WIDE_A);
			await fs.writeFile(fileB, WIDE_B);
			await fs.symlink(fileA, link);
			await ageAll([fileA, fileB, link, tmpDir], 200);
			const point = async (target: string) => {
				await fs.symlink(target, `${link}.next`);
				await fs.rename(`${link}.next`, link);
			};
			return { fileA, fileB, link, point };
		}

		it("compares a row the full-width read took from another file than the search did", async () => {
			const { fileA, fileB, link, point } = await linkedPair();
			const { session, grepText } = await grepAroundWidening(link, {
				before: () => point(fileB),
				after: () => point(fileA),
			});
			expect(grepText).toContain("b".repeat(1_000));
			await editLine2(session, link);
			expect(await fs.readFile(fileA, "utf8")).toBe(WIDE_A);
		});

		// The file's own directory is swapped for the second read alone: the file's own ctime never
		// moves, only which file the path names.
		it("compares a row the full-width read took through a directory swapped for that read alone", async () => {
			const root = path.join(tmpDir, "widen-root");
			const dir = path.join(root, "a");
			const next = path.join(tmpDir, "widen-next");
			await fs.mkdir(dir, { recursive: true });
			await fs.mkdir(next);
			const filePath = path.join(dir, "f.txt");
			await fs.writeFile(filePath, WIDE_A);
			await fs.writeFile(path.join(next, "f.txt"), WIDE_B);
			await ageAll([root, dir, next, filePath, path.join(next, "f.txt"), tmpDir], 200);
			const { ctimeMs } = await fs.stat(filePath);
			const { session, grepText } = await grepAroundWidening(root, {
				before: async () => {
					await fs.rename(dir, `${dir}-old`);
					await fs.rename(next, dir);
				},
				after: async () => {
					await fs.rename(dir, next);
					await fs.rename(`${dir}-old`, dir);
				},
			});
			expect((await fs.stat(filePath)).ctimeMs).toBe(ctimeMs);
			expect(grepText).toContain("b".repeat(1_000));
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe(WIDE_A);
		});

		// The directory is swapped before the second read and left swapped, so that read and the tag
		// both read G while the context line above the match came from F's first read. Taking the
		// second read's version for the row would trust that context line under G's version; clearing
		// it leaves line 1 unseen.
		it("does not trust a context line the first read showed when the full-width read saw another file", async () => {
			const dir = path.join(tmpDir, "widen-ctx");
			const next = path.join(tmpDir, "widen-ctx-next");
			await fs.mkdir(dir);
			await fs.mkdir(next);
			const filePath = path.join(dir, "f.txt");
			const gText = `ctx G\nneedle ${"g".repeat(1_000)}\nkeep\n`;
			await fs.writeFile(filePath, `ctx F\nneedle ${"f".repeat(1_000)}\nkeep\n`);
			await fs.writeFile(path.join(next, "f.txt"), gText);
			await ageAll([dir, next, filePath, path.join(next, "f.txt"), tmpDir], 200);
			const { session, grepText } = await grepAroundWidening(
				filePath,
				{
					before: async () => {
						await fs.rename(dir, `${dir}-old`);
						await fs.rename(next, dir);
					},
				},
				1,
			);
			expect(grepText).toContain("ctx F");
			expect(grepText).toContain("g".repeat(1_000));
			const tag = getEditStore(session).headHash(filePath);
			expect(tag).not.toBeNull();
			await new EditTool(session, "hashline").execute("edit-widen-ctx", {
				input: `[${filePath}#${tag}]\nPUT 1.=1:\n+EDITED\n`,
			});
			expect(await fs.readFile(filePath, "utf8")).toBe(gText);
		});

		it("keeps trusting a row the full-width read took from the same file version", async () => {
			const { fileA, link, point } = await linkedPair();
			const { session, grepText, byHashText } = await grepAroundWidening(link, {
				before: () => point(fileA),
				after: () => point(fileA),
			});
			expect(grepText).toContain("a".repeat(1_000));
			expect(byHashText).not.toHaveBeenCalled();
			await editLine2(session, link);
			expect(await fs.readFile(fileA, "utf8")).toBe("keep\nEDITED\nkeep\n");
		});

		// Same inode, same size, mtime put back exactly, the session's clock 200 ms ahead: only the
		// ctime tells the search's read from the tag's.
		it("checks a file rewritten in place with its size and mtime restored, by its ctime", async () => {
			const filePath = path.join(tmpDir, "race-ctime-only.txt");
			const mtime = new Date("2025-01-01T00:00:00.000Z");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			await fs.utimes(filePath, mtime, mtime);
			await ageAll([filePath, tmpDir], 200);
			const before = await fs.stat(filePath);
			const { session, grepText } = await grepWhileChanging(filePath, async () => {
				await fs.writeFile(filePath, "keep\nneedle new\nkeep\n");
				await fs.utimes(filePath, mtime, mtime);
			});
			const after = await fs.stat(filePath);
			expect([after.ino, after.size, after.mtimeMs]).toEqual([before.ino, before.size, before.mtimeMs]);
			expect(grepText).toContain("needle old");
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nneedle new\nkeep\n");
		});

		it("compares a file whose matches carry no version", async () => {
			const filePath = path.join(tmpDir, "race-no-match-version.txt");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			await ageAll([filePath, tmpDir], 200);
			const session = createSession(tmpDir, { "grep.contextBefore": 0, "grep.contextAfter": 0 });
			const realGrep = piNatives.grep;
			vi.spyOn(piNatives, "grep").mockImplementation(async (options, ...rest) => {
				const result = await realGrep(options, ...rest);
				for (const match of result.matches) delete match.stamp;
				return result;
			});
			const byHashText = vi.spyOn(getEditStore(session), "byHashText");
			await new GrepTool(session).execute("grep-race-no-match-version", { pattern: "^needle", path: filePath });
			expect(byHashText).toHaveBeenCalled();
		});

		// The window is judged by the later of mtime and ctime: an old mtime with a ctime 1 s before the
		// search is inside it.
		it("compares a file whose mtime is old but whose ctime is inside the racy window", async () => {
			const filePath = path.join(tmpDir, "race-ctime-window.txt");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			await fs.utimes(filePath, new Date("2025-01-01T00:00:00Z"), new Date("2025-01-01T00:00:00Z"));
			const { ctimeMs } = await fs.stat(filePath);
			setSystemTime(new Date(Math.ceil(ctimeMs) + 1_000));
			const session = createSession(tmpDir, { "grep.contextBefore": 0, "grep.contextAfter": 0 });
			const byHashText = vi.spyOn(getEditStore(session), "byHashText");
			await new GrepTool(session).execute("grep-race-ctime-window", { pattern: "^needle", path: filePath });
			expect(byHashText).toHaveBeenCalled();
		});

		// A file system that reports no real inode or no ctime (FUSE, virtual file systems) gives a
		// file the same version however it changes: such a version never vouches for a row. Both
		// reads report the fake version while the file is rewritten at the same size in between.
		for (const [label, fake] of [
			["inode 0", "99:0:21:5:5"],
			["ctime 0", "99:7:21:0:0"],
		] as const) {
			it(`checks a same-size rewrite on a file system reporting ${label}`, async () => {
				const filePath = path.join(tmpDir, `race-fake-${fake.replaceAll(":", "-")}.txt`);
				await fs.writeFile(filePath, "keep\nneedle OLD\nkeep\n");
				await ageAll([filePath, tmpDir], 200);
				const session = createSession(tmpDir, { "grep.contextBefore": 0, "grep.contextAfter": 0 });
				const store = getEditStore(session);
				const realGrep = piNatives.grep;
				vi.spyOn(piNatives, "grep").mockImplementation(async (options, ...rest) => {
					const result = await realGrep(options, ...rest);
					for (const match of result.matches) match.stamp = fake;
					await fs.writeFile(filePath, "keep\nneedle NEW\nkeep\n");
					return result;
				});
				const record = store.recordSnapshotFileWithStamp.bind(store);
				vi.spyOn(store, "recordSnapshotFileWithStamp").mockImplementation(absolutePath => {
					const recorded = record(absolutePath);
					return recorded && { tag: recorded.tag, stamp: fake };
				});
				const grepText = textOutput(
					await new GrepTool(session).execute("grep-race-fake", { pattern: "^needle", path: filePath }),
				);
				expect(grepText).toContain("needle OLD");
				await editLine2(session, filePath);
				expect(await fs.readFile(filePath, "utf8")).toBe("keep\nneedle NEW\nkeep\n");
			});
		}

		// The tag's read can land on another file than the stat before it (a directory swapped for
		// that read and swapped back): the stamp cache keeps a tag only for the version that stat
		// saw, so the next grep of the unchanged file reads it again and tags it as it is.
		it("keeps an unchanged file editable after its directory was swapped around the tag's read", async () => {
			const cur = path.join(tmpDir, "cache-cur");
			const other = path.join(tmpDir, "cache-other");
			await fs.mkdir(cur);
			await fs.mkdir(other);
			const filePath = path.join(cur, "target.txt");
			await fs.writeFile(filePath, "keep\nneedle A\nkeep\n");
			await fs.writeFile(path.join(other, "target.txt"), "keep\nneedle B\nkeep\n");
			await ageAll([cur, other, filePath, path.join(other, "target.txt"), tmpDir], 200);
			const session = createSession(tmpDir, { "grep.contextBefore": 0, "grep.contextAfter": 0 });
			const store = getEditStore(session);
			const record = store.recordSnapshotFileWithStamp.bind(store);
			let swapped = false;
			vi.spyOn(store, "recordSnapshotFileWithStamp").mockImplementation(absolutePath => {
				if (swapped) return record(absolutePath);
				swapped = true;
				renameSync(cur, `${cur}-a`);
				renameSync(other, cur);
				try {
					return record(absolutePath);
				} finally {
					renameSync(cur, other);
					renameSync(`${cur}-a`, cur);
				}
			});
			await new GrepTool(session).execute("grep-cache-first", { pattern: "^needle", path: filePath });
			const grepText = textOutput(
				await new GrepTool(session).execute("grep-cache-again", { pattern: "^needle", path: filePath }),
			);
			expect(swapped).toBe(true);
			expect(grepText).toContain("needle A");
			await editLine2(session, filePath);
			expect(await fs.readFile(filePath, "utf8")).toBe("keep\nEDITED\nkeep\n");
		});

		// The racy window exists: a file last changed less than RACY_STAMP_WINDOW_MS before the search
		// is compared, since a coarse stamp cannot order it against the search's own reads.
		it("compares a file changed just inside the racy window", async () => {
			const filePath = path.join(tmpDir, "race-window.txt");
			await fs.writeFile(filePath, "keep\nneedle old\nkeep\n");
			await ageAll([filePath, tmpDir], -200);
			const session = createSession(tmpDir, { "grep.contextBefore": 0, "grep.contextAfter": 0 });
			const byHashText = vi.spyOn(getEditStore(session), "byHashText");
			await new GrepTool(session).execute("grep-race-window", { pattern: "^needle", path: filePath });
			expect(byHashText).toHaveBeenCalled();
		});
	});
});
