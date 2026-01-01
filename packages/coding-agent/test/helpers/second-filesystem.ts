import { spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * A directory on another filesystem than `os.tmpdir()`, where test sessions live, so a move into it really crosses
 * devices: `configured` when set (callers pass `OMP_TEST_CROSS_DEVICE_DIR`), else `/dev/shm` (tmpfs on Linux).
 * `undefined` when neither qualifies: whether such a move works is then unknown to the caller. The answer is absolute,
 * as the destination `moveTo` resolves is, so a relative value compares equal. A candidate qualifies only once this
 * process has made a directory in it and removed it again, as a caller's own `mkdtemp` there must: a file, a device,
 * or a directory it may not write or search falls through to the next candidate.
 */
export function secondFilesystemDir(configured: string | undefined): string | undefined {
	const tmpDevice = fs.statSync(os.tmpdir()).dev;
	for (const value of [configured, "/dev/shm"]) {
		if (!value) continue;
		const candidate = path.resolve(value);
		try {
			if (fs.statSync(candidate).dev === tmpDevice) continue;
			fs.rmdirSync(fs.mkdtempSync(path.join(candidate, "omp-second-filesystem-probe-")));
			return candidate;
		} catch {
			// Absent, or it refused the directory: not a candidate.
		}
	}
	return undefined;
}

/**
 * The gate files a journal path leaves in its directory once a writer took its gate: the sidecar `.<name>.lock.os`,
 * which file storage keeps for good (`FileSessionStorage.#osGatePath`). Windows gates with a named mutex and leaves
 * no file.
 */
export function gateFiles(journal: string): string[] {
	return process.platform === "win32" ? [] : [`.${path.basename(journal)}.lock.os`];
}

type RenameSync = (from: string, to: string) => void;

/**
 * Spy on `fs.renameSync`, the call file storage's `rename` makes under the destination's publish gate, so a fault
 * there meets the gate as a real one would: a rename of one of `journals` goes to `onJournal` with the real call, any
 * other rename runs as it would. The caller restores the spy.
 */
export function spyOnJournalRename(
	journals: string[],
	onJournal: (from: string, to: string, rename: RenameSync) => void,
) {
	const renameSync = fs.renameSync.bind(fs);
	return spyOn(fs, "renameSync").mockImplementation((from, to) => {
		if (journals.includes(from.toString())) return onJournal(from.toString(), to.toString(), renameSync);
		return renameSync(from, to);
	});
}
