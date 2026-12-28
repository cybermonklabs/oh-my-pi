import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { collectGcErrors, runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { spendSidecarPath } from "@oh-my-pi/pi-coding-agent/session/session-spend";
import { FileSessionStorage, SessionLockError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { FileLock as NativeFileLock } from "@oh-my-pi/pi-natives";
import { getConfigRootDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { gateFiles, secondFilesystemDir, spyOnJournalRename } from "../helpers/second-filesystem";
import { beginSettingsTest, restoreSettingsTestState } from "../helpers/settings-test-state";

/** The OS gate's sidecar that file storage keeps beside a journal path it locked (`FileSessionStorage.#osGatePath`). */
function gateOf(journal: string): string {
	return `.${path.basename(journal)}.lock.os`;
}

async function listing(dir: string): Promise<string[]> {
	return (await fsp.readdir(dir)).sort();
}

function fault(message: string, code: string): Error {
	return Object.assign(new Error(message), { code });
}

/**
 * Refuse the move of the artifacts directory, so a move whose session file landed rolls it back. `beforeRefusal`
 * runs first, while the session file is at the destination.
 */
function denyArtifactMove(artifacts: string, beforeRefusal?: () => void) {
	const rename = fs.promises.rename.bind(fs.promises);
	return spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
		if (from.toString() === artifacts) {
			beforeRefusal?.();
			throw fault("artifact move denied", "EACCES");
		}
		return rename(from, to);
	});
}

const fallbackFilesystem = secondFilesystemDir(undefined);
const otherFilesystem = secondFilesystemDir(process.env.OMP_TEST_CROSS_DEVICE_DIR);
/** With no second filesystem a real cross-device row is skipped, and its name says the result is unknown. */
function realCrossDeviceRow(dir: string | undefined, name: string): string {
	if (dir !== undefined) return name;
	return `UNKNOWN, skipped (no writable second filesystem; set OMP_TEST_CROSS_DEVICE_DIR): ${name}`;
}

/** A value `OMP_TEST_CROSS_DEVICE_DIR` may hold, made under `scratch`, and the directory chosen for it. */
interface CrossDeviceCandidate {
	what: string;
	rootSkips?: true;
	make(scratch: string): { configured: string; chosen: string };
}

describe("SessionManager.moveTo that does not land", () => {
	let testAgentDir: string;
	let cwdA: string;
	let cwdB: string;
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	const fallbackAgentDir = path.join(getConfigRootDir(), "agent");

	beforeEach(async () => {
		testAgentDir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-move-rollback-"));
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

	/**
	 * A session on disk with an artifacts directory, and its directory's listing before any move. The listing already
	 * holds the journal's gate sidecar where the gate is a file: the session's own writes took that gate, and file
	 * storage keeps the sidecar for good. `sessionDir` defaults to a custom directory; `null` takes the cwd's own.
	 */
	async function sessionOnDisk(sessionDir: string | null = path.join(testAgentDir, "custom")) {
		const session = SessionManager.create(cwdA, sessionDir ?? undefined);
		await session.ensureOnDisk();
		const oldFile = session.getSessionFile()!;
		const oldArtifacts = oldFile.slice(0, -6);
		await fsp.mkdir(oldArtifacts);
		await Bun.write(path.join(oldArtifacts, "1.bash.log"), "saved output");
		const sourceDir = path.dirname(oldFile);
		const sourceBefore = await listing(sourceDir);
		expect(sourceBefore.filter(name => name.endsWith(".jsonl.lock.os"))).toEqual(gateFiles(oldFile));
		expect(sourceBefore).not.toContain(`.${path.basename(oldFile)}.lock`);
		return { session, oldFile, oldArtifacts, sourceDir, sourceBefore };
	}

	it("leaves the destination only its gate when the session file's rename fails", async () => {
		const { session, oldFile, sourceDir, sourceBefore } = await sessionOnDisk();
		const destinationDir = path.join(testAgentDir, "destination");
		let refused = 0;
		const renameSpy = spyOnJournalRename([oldFile], () => {
			refused++;
			throw fault("rename denied", "EACCES");
		});
		try {
			await expect(session.moveTo(cwdB, destinationDir)).rejects.toThrow("rename denied");
		} finally {
			renameSpy.mockRestore();
		}
		expect(refused).toBe(1);
		expect(session.getSessionFile()).toBe(oldFile);
		// No journal and no publish lockfile: what stays is the gate the rename took, as after any write there.
		expect(await listing(destinationDir)).toEqual(gateFiles(oldFile));
		expect(await listing(sourceDir)).toEqual(sourceBefore);
		await session.close();
	});

	it("leaves the destination only its gate when a cross-device move of the session file rolls back", async () => {
		const { session, oldFile, oldArtifacts, sourceDir, sourceBefore } = await sessionOnDisk();
		const destinationDir = path.join(testAgentDir, "destination");
		const destinationFile = path.join(destinationDir, path.basename(oldFile));
		// The session file's rename crosses devices both ways (the move and its rollback), so it is copied.
		let crossed = 0;
		const journalSpy = spyOnJournalRename([oldFile, destinationFile], () => {
			crossed++;
			throw fault("cross-device move", "EXDEV");
		});
		const artifactSpy = denyArtifactMove(oldArtifacts);
		try {
			await expect(session.moveTo(cwdB, destinationDir)).rejects.toThrow("artifact move denied");
		} finally {
			journalSpy.mockRestore();
			artifactSpy.mockRestore();
		}
		expect(crossed).toBe(2);
		expect(session.getSessionFile()).toBe(oldFile);
		expect(await Bun.file(path.join(oldArtifacts, "1.bash.log")).text()).toBe("saved output");
		expect(await listing(destinationDir)).toEqual(gateFiles(destinationFile));
		expect(await listing(sourceDir)).toEqual(sourceBefore);
		await session.close();
	});

	it("leaves the destination only its gate when a move of the session file on one device rolls back", async () => {
		const { session, oldFile, oldArtifacts, sourceDir, sourceBefore } = await sessionOnDisk();
		const destinationDir = path.join(testAgentDir, "destination");
		const destinationFile = path.join(destinationDir, path.basename(oldFile));
		const renamed: string[] = [];
		const journalSpy = spyOnJournalRename([oldFile, destinationFile], (from, to, rename) => {
			renamed.push(from);
			rename(from, to);
		});
		const artifactSpy = denyArtifactMove(oldArtifacts);
		try {
			await expect(session.moveTo(cwdB, destinationDir)).rejects.toThrow("artifact move denied");
		} finally {
			journalSpy.mockRestore();
			artifactSpy.mockRestore();
		}
		expect(renamed).toEqual([oldFile, destinationFile]);
		expect(session.getSessionFile()).toBe(oldFile);
		expect(await listing(destinationDir)).toEqual(gateFiles(destinationFile));
		expect(await listing(sourceDir)).toEqual(sourceBefore);
		await session.close();
	});

	/** A move into a fresh directory under `filesystem` whose artifacts cannot follow: it crosses devices both ways. */
	async function rollBackAcrossFilesystems(filesystem: string): Promise<void> {
		const destinationDir = await fsp.mkdtemp(path.join(filesystem, "omp-move-rollback-"));
		try {
			const { session, oldFile, oldArtifacts, sourceDir, sourceBefore } = await sessionOnDisk();
			expect(fs.statSync(oldFile).dev).not.toBe(fs.statSync(destinationDir).dev);
			const destinationFile = path.join(destinationDir, path.basename(oldFile));
			// The rename is the real one; the spy only counts the cross-device refusals it meets, both ways.
			let crossed = 0;
			const journalSpy = spyOnJournalRename([oldFile, destinationFile], (from, to, rename) => {
				try {
					rename(from, to);
				} catch (err) {
					if ((err as NodeJS.ErrnoException).code === "EXDEV") crossed++;
					throw err;
				}
			});
			const artifactSpy = denyArtifactMove(oldArtifacts);
			try {
				await expect(session.moveTo(cwdB, destinationDir)).rejects.toThrow("artifact move denied");
			} finally {
				journalSpy.mockRestore();
				artifactSpy.mockRestore();
			}
			expect(crossed).toBe(2);
			expect(session.getSessionFile()).toBe(oldFile);
			expect(await listing(destinationDir)).toEqual(gateFiles(destinationFile));
			expect(await listing(sourceDir)).toEqual(sourceBefore);
			await session.close();
		} finally {
			await fsp.rm(destinationDir, { recursive: true, force: true });
		}
	}

	const acrossFilesystems = "leaves the destination only its gate when a move across two real filesystems rolls back";
	it.skipIf(otherFilesystem === undefined)(realCrossDeviceRow(otherFilesystem, acrossFilesystems), () =>
		rollBackAcrossFilesystems(otherFilesystem!),
	);

	/**
	 * What `OMP_TEST_CROSS_DEVICE_DIR` may name, made in a fresh directory on the fallback filesystem, and the directory
	 * `secondFilesystemDir` must choose for it: the candidate itself, absolute, or the fallback past one it cannot use.
	 */
	const candidates: CrossDeviceCandidate[] = [
		{
			what: "a relative directory",
			make: scratch => ({ configured: path.relative(process.cwd(), scratch), chosen: scratch }),
		},
		{ what: "/dev/null", make: () => ({ configured: "/dev/null", chosen: fallbackFilesystem! }) },
		{
			what: "a directory it may write but not search (mode 0666)",
			// A directory's mode refuses root nothing.
			rootSkips: true,
			make: scratch => {
				fs.chmodSync(scratch, 0o666);
				return { configured: scratch, chosen: fallbackFilesystem! };
			},
		},
	];
	for (const { what, rootSkips, make } of candidates) {
		const name = `rolls back across two real filesystems when OMP_TEST_CROSS_DEVICE_DIR is ${what}`;
		const rootSkipped = rootSkips === true && process.getuid?.() === 0;
		it.skipIf(fallbackFilesystem === undefined || rootSkipped)(
			rootSkipped
				? `UNKNOWN, skipped (root searches any directory): ${name}`
				: realCrossDeviceRow(fallbackFilesystem, name),
			async () => {
				const scratch = await fsp.mkdtemp(path.join(fallbackFilesystem!, "omp-move-candidate-"));
				try {
					const { configured, chosen } = make(scratch);
					const dir = secondFilesystemDir(configured);
					expect(dir).toBe(chosen);
					await rollBackAcrossFilesystems(dir!);
				} finally {
					fs.chmodSync(scratch, 0o700);
					await fsp.rm(scratch, { recursive: true, force: true });
				}
			},
		);
	}

	it("keeps a destination gate sidecar that a writer there took before the move", async () => {
		const { session, oldFile, oldArtifacts } = await sessionOnDisk();
		const destinationDir = path.join(testAgentDir, "destination");
		// The session lived in the destination once and moved back: its gate sidecar there stays for good.
		await session.moveTo(cwdB, destinationDir);
		await session.moveTo(cwdA, path.dirname(oldFile));
		expect(session.getSessionFile()).toBe(oldFile);
		const destinationBefore = await listing(destinationDir);
		expect(destinationBefore.filter(name => name.endsWith(".jsonl.lock.os"))).toEqual(gateFiles(oldFile));
		const artifactSpy = denyArtifactMove(oldArtifacts);
		try {
			await expect(session.moveTo(cwdB, destinationDir)).rejects.toThrow("artifact move denied");
		} finally {
			artifactSpy.mockRestore();
		}
		expect(session.getSessionFile()).toBe(oldFile);
		expect(await listing(destinationDir)).toEqual(destinationBefore);
		await session.close();
	});

	it("keeps the writer claim on the journal a rolled-back move put back", async () => {
		const { session, oldFile, oldArtifacts } = await sessionOnDisk();
		const sessionId = session.getSessionId();
		expect(session.holdsRequestCaptureLease(sessionId)).toBe(true);
		const artifactSpy = denyArtifactMove(oldArtifacts);
		try {
			await expect(session.moveTo(cwdB, path.join(testAgentDir, "destination"))).rejects.toThrow(
				"artifact move denied",
			);
		} finally {
			artifactSpy.mockRestore();
		}
		expect(session.getSessionFile()).toBe(oldFile);
		expect(session.holdsRequestCaptureLease(sessionId)).toBe(true);
		await session.close();
	});

	/**
	 * The gate a move that did not land leaves at the destination is the state every later user of that directory
	 * meets: the sidecar where the gate is a file, beside no journal. Each row below checks that this state is there,
	 * then that a later user of the path or the directory works as beside any other gate sidecar.
	 */
	describe("the gate a move that did not land leaves", () => {
		/** Roll a move of a fresh session back after its journal landed in `destinationDir` (`null`: cwd B's own). */
		async function rolledBackMove(destinationDir: string | null, sessionDir?: string | null) {
			const source = await sessionOnDisk(sessionDir);
			const dir = destinationDir ?? SessionManager.getDefaultSessionDir(cwdB);
			const destinationFile = path.join(dir, path.basename(source.oldFile));
			const artifactSpy = denyArtifactMove(source.oldArtifacts);
			try {
				await expect(source.session.moveTo(cwdB, destinationDir ?? undefined)).rejects.toThrow(
					"artifact move denied",
				);
			} finally {
				artifactSpy.mockRestore();
			}
			expect(source.session.getSessionFile()).toBe(source.oldFile);
			// The state under test: the destination holds the gate the move took, and nothing else.
			expect(await listing(dir)).toEqual(gateFiles(destinationFile));
			return { ...source, destinationDir: dir, destinationFile };
		}

		function userTurn(text: string) {
			return { role: "user" as const, content: text, timestamp: Date.now() };
		}

		async function userTexts(file: string): Promise<string[]> {
			return (await loadEntriesFromFile(file)).flatMap(entry =>
				entry.type === "message" && entry.message.role === "user" && typeof entry.message.content === "string"
					? [entry.message.content]
					: [],
			);
		}

		it("lets a later open write the journal at that path, under that gate", async () => {
			const destinationDir = path.join(testAgentDir, "destination");
			const { session, oldFile, destinationFile } = await rolledBackMove(destinationDir);
			session.appendMessage(userTurn("before the later move"));
			await session.close();
			// A later process opens the session and moves it where the first move did not land.
			const later = await SessionManager.open(oldFile);
			await later.moveTo(cwdB, destinationDir);
			expect(later.getSessionFile()).toBe(destinationFile);
			await later.close();
			// A later open of the journal there writes it.
			const reopened = await SessionManager.open(destinationFile);
			reopened.appendMessage(userTurn("after the later open"));
			await reopened.close();
			expect(await userTexts(destinationFile)).toEqual(["before the later move", "after the later open"]);
			// The gate the failed move left is the one a writer at the path takes: while another holds it, a write
			// there waits and is refused.
			const holder = NativeFileLock.tryAcquire(path.join(destinationDir, gateOf(destinationFile)));
			expect(holder.acquired).toBe(true);
			try {
				expect(() => new FileSessionStorage().writeTextSync(destinationFile, "replacement\n")).toThrow(
					SessionLockError,
				);
			} finally {
				holder.release();
			}
			expect(await userTexts(destinationFile)).toEqual(["before the later move", "after the later open"]);
		});

		it("lets a later move to the same destination land", async () => {
			const destinationDir = path.join(testAgentDir, "destination");
			const { session, destinationFile } = await rolledBackMove(destinationDir);
			await session.moveTo(cwdB, destinationDir);
			expect(session.getSessionFile()).toBe(destinationFile);
			session.appendMessage(userTurn("after the move landed"));
			await session.close();
			const landed = [destinationFile, destinationFile.slice(0, -6), spendSidecarPath(destinationFile)].map(file =>
				path.basename(file),
			);
			expect(await listing(destinationDir)).toEqual([...landed, ...gateFiles(destinationFile)].sort());
			expect(await Bun.file(path.join(destinationFile.slice(0, -6), "1.bash.log")).text()).toBe("saved output");
			expect(await userTexts(destinationFile)).toEqual(["after the move landed"]);
		});

		it("lists no session at the destination and the session at its source", async () => {
			const { session, oldFile } = await rolledBackMove(null, null);
			session.appendMessage(userTurn("kept at its source"));
			await session.flush();
			expect(await SessionManager.list(cwdB)).toEqual([]);
			expect((await SessionManager.list(cwdA)).map(info => info.path)).toEqual([oldFile]);
			expect((await SessionManager.listAll()).map(info => info.path)).toEqual([oldFile]);
			await session.close();
		});

		it("runs gc beside it without an error", async () => {
			const { session, oldFile, destinationDir, destinationFile } = await rolledBackMove(null, null);
			await session.close();
			const journal = await Bun.file(oldFile).text();
			const settingsState = beginSettingsTest();
			let errors: string[];
			try {
				errors = collectGcErrors(await runGcCommand({ flags: { agentDir: testAgentDir, apply: true } }));
			} finally {
				restoreSettingsTestState(settingsState);
				AgentStorage.close();
			}
			expect(errors).toEqual([]);
			expect(await Bun.file(oldFile).text()).toBe(journal);
			expect(await listing(destinationDir)).toEqual(gateFiles(destinationFile));
		});
	});

	/**
	 * Removing that gate is not safe: a writer that opened the gate file before the removal locks the removed file
	 * after it, while a writer that opens the path then makes and locks a new one, and both write at once. A hard
	 * link taken while the journal sat at the destination stands for the first writer's open descriptor: locking it
	 * locks the file the gate file was then. Windows gates with a named mutex: no file to open early.
	 */
	describe.skipIf(process.platform === "win32")("one writer at a time at the gate a rolled-back move leaves", () => {
		async function rollBackWithEarlyOpen() {
			const custom = path.join(testAgentDir, "custom");
			const session = SessionManager.create(cwdA, custom);
			await session.ensureOnDisk();
			const oldFile = session.getSessionFile()!;
			const oldArtifacts = oldFile.slice(0, -6);
			await fsp.mkdir(oldArtifacts);
			const destinationDir = path.join(testAgentDir, "destination");
			const destinationFile = path.join(destinationDir, path.basename(oldFile));
			const gatePath = path.join(destinationDir, gateOf(destinationFile));
			const openedEarly = path.join(testAgentDir, "gate-opened-before-the-rollback");
			const artifactSpy = denyArtifactMove(oldArtifacts, () => fs.linkSync(gatePath, openedEarly));
			try {
				await expect(session.moveTo(cwdB, destinationDir)).rejects.toThrow("artifact move denied");
			} finally {
				artifactSpy.mockRestore();
			}
			expect(session.getSessionFile()).toBe(oldFile);
			expect(fs.existsSync(openedEarly)).toBe(true);
			await session.close();
			return { destinationFile, gatePath, openedEarly };
		}

		it("refuses a writer at the path while the writer that opened the gate early holds it", async () => {
			const { destinationFile, gatePath, openedEarly } = await rollBackWithEarlyOpen();
			const early = NativeFileLock.tryAcquire(openedEarly);
			expect(early.acquired).toBe(true);
			let second: string;
			try {
				new FileSessionStorage().writeTextSync(destinationFile, "second writer\n");
				second = "wrote";
			} catch (err) {
				second = err instanceof SessionLockError ? "refused" : String(err);
			} finally {
				early.release();
			}
			const gateIsTheEarlyFile = fs.statSync(gatePath).ino === fs.statSync(openedEarly).ino;
			expect({ second, gateIsTheEarlyFile }).toEqual({ second: "refused", gateIsTheEarlyFile: true });
			expect(fs.existsSync(destinationFile)).toBe(false);
		});

		it("keeps an append another writer made while the early writer's failed append rolls back", async () => {
			const { destinationFile, openedEarly } = await rollBackWithEarlyOpen();
			const timestamp = "2026-01-01T00:00:00.000Z";
			const header = `${JSON.stringify({ type: "session", version: 3, id: "later", timestamp, cwd: cwdB })}\n`;
			// The next journal at the path (a later move of a session, say), and two writers on it.
			fs.writeFileSync(destinationFile, header);
			const first = new FileSessionStorage().openWriter(destinationFile);
			const second = new FileSessionStorage().openWriter(destinationFile);
			const firstLine = '{"type":"custom","note":"first writer"}\n';
			const goodLine = '{"type":"custom","note":"good append"}\n';
			// The first writer's gate claim locks the file it opened before the rollback.
			const tryAcquire = NativeFileLock.tryAcquire.bind(NativeFileLock);
			let early = true;
			const lockSpy = spyOn(NativeFileLock, "tryAcquire").mockImplementation((target: string) => {
				if (early && target.endsWith(gateOf(destinationFile))) {
					early = false;
					return tryAcquire(openedEarly);
				}
				return tryAcquire(target);
			});
			// The first writer's append writes part of its line and fails; the second appends in between.
			const writeSync = fs.writeSync.bind(fs) as (...args: unknown[]) => number;
			let during = "not reached";
			const partialWrite = (fd: number, buffer: unknown, ...rest: unknown[]): number => {
				if (!Buffer.isBuffer(buffer) || !buffer.toString().includes("first writer")) {
					return writeSync(fd, buffer, ...rest);
				}
				writeSync(fd, buffer, 0, 8);
				try {
					second.appendSync!(goodLine);
					during = "appended";
				} catch (err) {
					during = err instanceof SessionLockError ? "refused" : String(err);
				}
				throw fault("no space left on device", "ENOSPC");
			};
			const writeSpy = spyOn(fs, "writeSync").mockImplementation(partialWrite as typeof fs.writeSync);
			try {
				expect(() => first.appendSync!(firstLine)).toThrow("no space left on device");
			} finally {
				writeSpy.mockRestore();
				lockSpy.mockRestore();
			}
			const afterRollback = fs.readFileSync(destinationFile, "utf8");
			const acknowledgedAppendLost = during === "appended" && !afterRollback.includes(goodLine);
			expect({ during, acknowledgedAppendLost }).toEqual({ during: "refused", acknowledgedAppendLost: false });
			expect(afterRollback).toBe(header);
			// Refused while the first writer held the gate, the append lands once it is free.
			const retry = new FileSessionStorage().openWriter(destinationFile);
			retry.appendSync!(goodLine);
			await retry.close();
			expect(fs.readFileSync(destinationFile, "utf8")).toBe(header + goodLine);
			await first.close().catch(() => {});
			await second.close().catch(() => {});
		});
	});
});
