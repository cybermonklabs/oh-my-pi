/**
 * A synchronous exit flush never reports a turn durable that it did not write.
 *
 * While a move across devices publishes the session's journal, entries made meanwhile wait in memory: the file at the
 * source is about to lose its name and the copy is not the session's until the removal lands. A process that exits
 * then would lose them, so `flushSyncThenConfirm()` does not answer `undefined` (its durable answer) there: it hands
 * back a promise that waits for the move and writes them, and rejects naming the session's file if they are still not
 * on disk. `flushSync()` throws the same named error.
 *
 * The child process below does what an exit path does: it completes a turn and calls that API inside the publish
 * window, writes down what it was told, and exits when it was told the session is durable.
 */
import { afterEach, beforeEach, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { type SessionEntriesHeldByMoveError, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getConfigRootDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { makeAssistantMessage } from "./helpers";

const tmp = os.tmpdir();
/** A writable directory on another filesystem than os.tmpdir(), if the container has one. */
const otherDevice = ["/scratch/tmp", "/var/tmp", "/dev/shm", os.homedir()].find(c => {
	try {
		if (fs.statSync(c).dev === fs.statSync(tmp).dev) return false;
		fs.rmdirSync(fs.mkdtempSync(path.join(c, "omp-exit-publish-")));
		return true;
	} catch {
		return false;
	}
});

const CHILD = `
	import fs from "node:fs";
	import path from "node:path";
	import { SessionManager } from "./src/session/session-manager.ts";
	import { setAgentDir } from "@oh-my-pi/pi-utils";
	import { makeAssistantMessage } from "./test/session-manager/helpers.ts";
	const [root, destinationDir, marker, inWindow] = process.argv.slice(1);
	const cwdA = path.join(root, "a");
	const cwdB = path.join(root, "b");
	fs.mkdirSync(cwdA);
	fs.mkdirSync(cwdB);
	setAgentDir(root);
	const session = SessionManager.create(cwdA, path.join(root, "sessions"));
	session.appendMessage({ role: "user", content: "before move", timestamp: 1 });
	session.appendMessage(makeAssistantMessage());
	await session.flush();
	const source = session.getSessionFile();
	const destination = path.join(destinationDir, path.basename(source));
	const link = fs.promises.link.bind(fs.promises);
	let observed;
	let confirmed;
	const finish = atLink => {
		if (observed) return;
		session.appendMessage({ role: "user", content: "last turn before exit", timestamp: 2 });
		session.appendMessage(makeAssistantMessage());
		let threw;
		try {
			confirmed = session.flushSyncThenConfirm();
		} catch (error) {
			threw = error instanceof Error ? error.name : String(error);
		}
		observed = { source, destination, atLink, reportedSync: confirmed === undefined && threw === undefined, threw };
		fs.writeFileSync(marker, JSON.stringify(observed));
		// An exit path exits as soon as it is told the session is durable.
		if (observed.reportedSync) process.exit(0);
	};
	fs.promises.link = async (from, to) => {
		await link(from, to);
		if (inWindow === "true" && to.toString() === destination && from.toString().endsWith(".move")) finish(true);
	};
	await session.moveTo(cwdB, destinationDir);
	if (inWindow !== "true") finish(false);
	// The promise settles once the move has: an exit path that awaits it learns whether the turn is on disk.
	if (confirmed) {
		observed.confirmed = await confirmed.then(
			() => "resolved",
			error => (error instanceof Error ? error.name : String(error)),
		);
		fs.writeFileSync(marker, JSON.stringify(observed));
	}
	await session.close();
`;

let root: string;
let destinationDir: string | undefined;

beforeEach(async () => {
	if (!otherDevice) throw new Error(`UNKNOWN: no writable directory on another filesystem than ${tmp}`);
	root = await fsp.mkdtemp(path.join(tmp, "omp-exit-publish-"));
	destinationDir = await fsp.mkdtemp(path.join(otherDevice, "omp-exit-publish-dest-"));
});

afterEach(async () => {
	await fsp.rm(root, { recursive: true, force: true });
	if (destinationDir) await fsp.rm(destinationDir, { recursive: true, force: true });
});

for (const inWindow of [false, true]) {
	it(
		inWindow
			? "keeps the last turn when the exit flush runs inside the publish window"
			: "keeps the last turn when the same exit flush runs once the move settled (control)",
		async () => {
			const marker = path.join(root, "observed.json");
			const child = Bun.spawn([process.execPath, "-e", CHILD, root, destinationDir!, marker, String(inWindow)], {
				cwd: process.cwd(),
				stdout: "pipe",
				stderr: "pipe",
			});
			const [code, errors] = await Promise.all([child.exited, new Response(child.stderr).text()]);
			if (code !== 0) throw new Error(errors);
			const observed = await Bun.file(marker).json();
			expect(observed.atLink).toBe(inWindow);
			const present = [observed.source, observed.destination].filter(file => fs.existsSync(file));
			expect(present.length).toBeGreaterThan(0);
			const turns: unknown[] = [];
			for (const file of present) {
				for (const row of await loadEntriesFromFile(file)) {
					if (row.type === "message" && row.message.role === "user") turns.push(row.message.content);
				}
			}
			// Either the exit flush wrote the turn, or it said it could not: never the durable answer without it.
			if (observed.reportedSync) expect(turns).toContain("last turn before exit");
			else
				expect({ inWindow, threw: observed.threw, confirmed: observed.confirmed }).toEqual({
					inWindow: true,
					threw: undefined,
					confirmed: "resolved",
				});
			// The move still landed, and whatever it was told, the turn is in the journal the session kept.
			expect(turns).toContain("last turn before exit");
		},
		120_000,
	);
}

it("throws a named error from flushSync inside the publish window, and the move then writes the turn", async () => {
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	setAgentDir(root);
	const cwdA = path.join(root, "a");
	const cwdB = path.join(root, "b");
	await fsp.mkdir(cwdA);
	await fsp.mkdir(cwdB);
	const session = SessionManager.create(cwdA, path.join(root, "sessions"));
	try {
		session.appendMessage({ role: "user", content: "before move", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		await session.flush();
		const source = session.getSessionFile()!;
		const destination = path.join(destinationDir!, path.basename(source));
		const link = fs.promises.link.bind(fs.promises);
		let thrown: unknown;
		const spy = spyOn(fs.promises, "link").mockImplementation(async (from, to) => {
			await link(from, to);
			if (to.toString() !== destination) return;
			session.appendMessage({ role: "user", content: "turn inside the window", timestamp: 2 });
			try {
				session.flushSync();
			} catch (error) {
				thrown = error;
			}
		});
		try {
			await session.moveTo(cwdB, destinationDir!);
		} finally {
			spy.mockRestore();
		}
		const held = thrown as SessionEntriesHeldByMoveError | undefined;
		expect({
			name: held?.name,
			sessionFile: held?.sessionFile,
			destination: held?.destination,
			entries: held?.entries,
		}).toEqual({
			name: "SessionEntriesHeldByMoveError",
			sessionFile: source,
			destination,
			entries: 1,
		});
		expect(held?.message).toContain(source);
		const turns = (await loadEntriesFromFile(destination)).flatMap(row =>
			row.type === "message" && row.message.role === "user" ? [row.message.content] : [],
		);
		expect(turns).toEqual(["before move", "turn inside the window"]);
	} finally {
		await session.close().catch(() => {});
		closeSessionIndex();
		setAgentDir(originalAgentDir ?? path.join(getConfigRootDir(), "agent"));
		if (!originalAgentDir) delete process.env.PI_CODING_AGENT_DIR;
	}
});

/**
 * The same question asked through the exit record's own call, in this process, at the two seams a reader asked for:
 * inside the publishing window (after the copy is linked in, before the source's name goes) and while the copy is
 * still staged. Either the entry is on disk when the call returns, or the call says it is not.
 */
for (const seam of ["while the copy is staged", "inside the publishing window"] as const) {
	it(`reports an entry made ${seam} as on disk or as not durable`, async () => {
		const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
		setAgentDir(root);
		const cwdA = path.join(root, "a");
		const cwdB = path.join(root, "b");
		await fsp.mkdir(cwdA);
		await fsp.mkdir(cwdB);
		const session = SessionManager.create(cwdA, path.join(root, "sessions"));
		try {
			session.appendMessage({ role: "user", content: "before move", timestamp: 1 });
			session.appendMessage(makeAssistantMessage());
			await session.flush();
			const source = session.getSessionFile()!;
			const destination = path.join(destinationDir!, path.basename(source));
			let seen: { onDisk: boolean; threw: string | undefined; returnedPromise: boolean } | undefined;
			const marker = "exit flush marker";
			const exitFlushNow = () => {
				if (seen) return;
				session.appendMessage({ role: "user", content: marker, timestamp: 2 });
				let threw: string | undefined;
				let flushed: Promise<void> | undefined;
				try {
					flushed = session.flushSyncThenConfirm();
					flushed?.catch(() => {});
				} catch (error) {
					threw = error instanceof Error ? error.name : String(error);
				}
				const onDisk = [source, destination].some(
					name => fs.existsSync(name) && fs.readFileSync(name, "utf8").includes(marker),
				);
				seen = { onDisk, threw, returnedPromise: flushed !== undefined };
			};
			const copyFile = fs.promises.copyFile.bind(fs.promises);
			const unlink = fs.promises.unlink.bind(fs.promises);
			const spies = [
				spyOn(fs.promises, "copyFile").mockImplementation(async (from, to, mode) => {
					await copyFile(from, to, mode);
					if (seam === "while the copy is staged" && from.toString() === source) exitFlushNow();
				}),
				spyOn(fs.promises, "unlink").mockImplementation(async file => {
					// The copy is linked in at the destination; the source's removal has not run yet.
					if (seam === "inside the publishing window" && file.toString() === source) exitFlushNow();
					await unlink(file);
				}),
			];
			try {
				await session.moveTo(cwdB, destinationDir!);
			} finally {
				for (const spy of spies) spy.mockRestore();
			}
			if (!seen) throw new Error(`UNKNOWN: the move never reached the seam ${seam}`);
			expect({ seam, durableOrSaidSo: seen.onDisk || seen.threw !== undefined || seen.returnedPromise }).toEqual({
				seam,
				durableOrSaidSo: true,
			});
			// While the copy is only staged the source is still the journal, so the entry is written at once.
			expect({ seam, onDisk: seen.onDisk }).toEqual({ seam, onDisk: seam === "while the copy is staged" });
			expect(await Bun.file(session.getSessionFile()!).text()).toContain(marker);
		} finally {
			await session.close().catch(() => {});
			closeSessionIndex();
			setAgentDir(originalAgentDir ?? path.join(getConfigRootDir(), "agent"));
			if (!originalAgentDir) delete process.env.PI_CODING_AGENT_DIR;
		}
	});
}
