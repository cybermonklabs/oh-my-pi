/**
 * Once a move across devices has put the whole journal at the destination and removed the source's name, the move
 * has happened: an error the move meets after that (closing a descriptor, removing its staged copy) is logged, and the
 * session manager points at the destination, never at the path that no longer exists.
 *
 * The move is real: the session lives under `os.tmpdir()` and moves to a directory on another filesystem, so the
 * journal's rename fails with `EXDEV` and the copy fallback runs. The fault row injects `EIO` into the first file
 * operation the move makes after the source's name is gone, after that operation really ran: closing a handle that was
 * opened on the source, or removing the staged `.move` copy.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getConfigRootDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { makeAssistantMessage } from "./helpers";

const tmp = os.tmpdir();
/** A writable directory on another filesystem than os.tmpdir(), if the container has one. */
const otherDevice = ["/scratch/tmp", "/var/tmp", "/dev/shm", os.homedir()].find(c => {
	try {
		if (fs.statSync(c).dev === fs.statSync(tmp).dev) return false;
		fs.rmdirSync(fs.mkdtempSync(path.join(c, "omp-move-after-unlink-")));
		return true;
	} catch {
		return false;
	}
});

type Fault = { copied: boolean; injected: string | undefined; restore(): void };

/**
 * Watch a move of `source`: whether it staged a copy (`.move`), and, with `inject`, fail the first close of a handle
 * opened on `source`, or removal of a staged copy, that runs once `source` is gone, with `EIO` after it ran.
 */
function watchMove(source: string, inject: boolean): Fault {
	const fault: Fault = { copied: false, injected: undefined, restore: () => {} };
	const sourceGone = () => !fs.existsSync(source);
	const eio = (what: string) => {
		fault.injected = what;
		return Object.assign(new Error(`EIO: i/o error, ${what}`), { code: "EIO", errno: -5 });
	};
	const copyFile = fs.promises.copyFile.bind(fs.promises);
	const open = fs.promises.open.bind(fs.promises);
	const unlink = fs.promises.unlink.bind(fs.promises);
	const spies = [
		spyOn(fs.promises, "copyFile").mockImplementation(async (from, to, mode) => {
			await copyFile(from, to, mode);
			if (from.toString() === source && to.toString().endsWith(".move")) fault.copied = true;
		}),
		spyOn(fs.promises, "open").mockImplementation(async (file, flags, mode) => {
			const handle = await open(file, flags, mode);
			if (!inject || file.toString() !== source) return handle;
			const close = handle.close.bind(handle);
			handle.close = async () => {
				await close();
				if (fault.injected === undefined && sourceGone()) throw eio("close of a handle on the source");
			};
			return handle;
		}),
		spyOn(fs.promises, "unlink").mockImplementation(async file => {
			await unlink(file);
			if (inject && fault.injected === undefined && file.toString().endsWith(".move") && sourceGone()) {
				throw eio("unlink of the staged copy");
			}
		}),
	];
	fault.restore = () => {
		for (const spy of spies) spy.mockRestore();
	};
	return fault;
}

describe("a move across devices that meets an error after the source is gone", () => {
	let testAgentDir: string;
	let destinationDir: string;
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	const fallbackAgentDir = path.join(getConfigRootDir(), "agent");

	beforeEach(async () => {
		if (!otherDevice) throw new Error(`UNKNOWN: no writable directory on another filesystem than ${tmp}`);
		testAgentDir = await fsp.mkdtemp(path.join(tmp, "omp-move-after-unlink-"));
		destinationDir = await fsp.mkdtemp(path.join(otherDevice, "omp-move-after-unlink-dest-"));
		setAgentDir(testAgentDir);
	});

	afterEach(async () => {
		closeSessionIndex();
		if (originalAgentDir) setAgentDir(originalAgentDir);
		else {
			setAgentDir(fallbackAgentDir);
			delete process.env.PI_CODING_AGENT_DIR;
		}
		await fsp.rm(testAgentDir, { recursive: true, force: true });
		if (destinationDir) await fsp.rm(destinationDir, { recursive: true, force: true });
	});

	async function moveSession(inject: boolean) {
		const cwdA = path.join(testAgentDir, "cwd-a");
		const cwdB = path.join(testAgentDir, "cwd-b");
		fs.mkdirSync(cwdA, { recursive: true });
		fs.mkdirSync(cwdB, { recursive: true });
		const session = SessionManager.create(cwdA, path.join(testAgentDir, "sessions"));
		for (let i = 0; i < 10; i++) {
			session.appendMessage({ role: "user", content: `turn ${i}`, timestamp: i });
			session.appendMessage(makeAssistantMessage());
		}
		await session.flush();
		const source = session.getSessionFile()!;
		const messages = (file: string) =>
			loadEntriesFromFile(file).then(entries => entries.filter(entry => entry.type === "message").length);
		const before = await messages(source);
		const fault = watchMove(source, inject);
		let error: unknown;
		try {
			await session.moveTo(cwdB, destinationDir);
		} catch (err) {
			error = err;
		} finally {
			fault.restore();
		}
		const current = session.getSessionFile()!;
		const result = {
			copied: fault.copied,
			injected: fault.injected,
			error: error instanceof Error ? error.message : error,
			points: current === path.join(destinationDir, path.basename(source)) ? "destination" : current,
			pointsAtExistingFile: fs.existsSync(current),
			sourceLeft: fs.existsSync(source),
			destinationMessages: await messages(path.join(destinationDir, path.basename(source))),
			stagedLeft: (await fsp.readdir(destinationDir)).filter(name => name.endsWith(".move")).length,
		};
		await session.close();
		return { before, result };
	}

	it("lands the move and points at the destination with no fault (control)", async () => {
		const { before, result } = await moveSession(false);
		expect(before).toBe(20);
		expect(result).toEqual({
			copied: true,
			injected: undefined,
			error: undefined,
			points: "destination",
			pointsAtExistingFile: true,
			sourceLeft: false,
			destinationMessages: 20,
			stagedLeft: 0,
		});
	});

	it("keeps the move and points at the destination when an operation after the source unlink fails with EIO", async () => {
		const { before, result } = await moveSession(true);
		expect(before).toBe(20);
		expect(result.injected).toBeDefined();
		expect({ ...result, injected: "injected", stagedLeft: undefined }).toEqual({
			copied: true,
			injected: "injected",
			error: undefined,
			points: "destination",
			pointsAtExistingFile: true,
			sourceLeft: false,
			destinationMessages: 20,
			stagedLeft: undefined,
		});
	});
});
