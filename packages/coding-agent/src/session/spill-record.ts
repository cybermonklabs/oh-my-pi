import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	artifactIdOfFileName,
	isArtifactId,
	isEexist,
	isEnoent,
	logger,
	spillFileName,
	toError,
} from "@oh-my-pi/pi-utils";
import { writeFileAtomically } from "../utils/atomic-file";
import { LOCAL_ROOT_DIR } from "./artifacts-dir-entries";

export const SPILL_RECORD = ".spills";

export function isSpillRootPath(relativeDirectory: string): boolean {
	const segments = relativeDirectory.split(/[\\/]/).filter(Boolean);
	return (
		segments.at(-1) === LOCAL_ROOT_DIR &&
		!segments.slice(0, -1).some(segment => segment.toLowerCase() === LOCAL_ROOT_DIR)
	);
}

export async function recordedSpillIds(directory: string): Promise<Set<string>> {
	try {
		const record = await fs.open(path.join(directory, SPILL_RECORD), constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			if (!(await record.stat()).isFile()) return new Set();
			const text = await record.readFile("utf8");
			return new Set(text.split("\n").filter(isArtifactId));
		} finally {
			await record.close();
		}
	} catch {
		return new Set();
	}
}

export async function recordSpillIds(directory: string, ids: readonly string[]): Promise<void> {
	if (ids.length === 0) return;
	try {
		const flags =
			constants.O_APPEND | constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK;
		const record = await fs.open(path.join(directory, SPILL_RECORD), flags);
		try {
			const stat = await record.stat();
			if (!stat.isFile()) return;
			let lead = "";
			if (stat.size > 0) {
				const last = Buffer.alloc(1);
				await record.read(last, 0, 1, stat.size - 1);
				if (last[0] !== 0x0a) lead = "\n";
			}
			await record.writeFile(`${lead}${ids.join("\n")}\n`);
		} finally {
			await record.close();
		}
	} catch (error) {
		logger.warn("Failed to record spill ownership", { directory, error: toError(error).message });
	}
}

export async function pruneSpillRecord(directory: string): Promise<void> {
	const file = path.join(directory, SPILL_RECORD);
	try {
		const stat = await fs.lstat(file);
		if (!stat.isFile()) return;
		const recorded = await recordedSpillIds(directory);
		const kept: string[] = [];
		for (const id of recorded) {
			const spill = await fs.lstat(path.join(directory, spillFileName(id))).catch(() => undefined);
			if (spill?.isFile()) kept.push(id);
		}
		if (kept.length === 0) await fs.unlink(file);
		else if (kept.length < recorded.size) await writeFileAtomically(file, `${kept.join("\n")}\n`, stat.mode & 0o777);
	} catch (error) {
		if (!isEnoent(error)) {
			logger.warn("Failed to prune spill ownership", { directory, error: toError(error).message });
		}
	}
}

export function spillCopyFilter(
	base: string,
	isSpillRoot: (relativeDirectory: string) => boolean = isSpillRootPath,
): (source: string, destination: string) => Promise<boolean> {
	const records = new Map<string, Promise<Set<string>>>();
	const root = path.resolve(base);
	return async (source, destination) => {
		const directory = path.dirname(path.resolve(source));
		const relative = path.relative(root, directory);
		const outside = relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
		if (outside || !isSpillRoot(relative)) return true;
		const name = path.basename(source);
		const id = artifactIdOfFileName(name);
		if (name === SPILL_RECORD) return !(await fs.lstat(source)).isFile();
		if (id === undefined || !id.includes("-") || !(await fs.lstat(source)).isFile()) return true;

		let recordedIds = records.get(directory);
		if (!recordedIds) {
			recordedIds = recordedSpillIds(directory);
			records.set(directory, recordedIds);
		}
		try {
			await fs.copyFile(source, destination, constants.COPYFILE_EXCL);
		} catch (error) {
			if (isEexist(error)) return false;
			throw error;
		}
		if ((await recordedIds).has(id)) await recordSpillIds(path.dirname(destination), [id]);
		return false;
	};
}
