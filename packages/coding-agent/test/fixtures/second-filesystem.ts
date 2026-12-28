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
